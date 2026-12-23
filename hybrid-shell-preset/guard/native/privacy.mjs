import { stripVTControlCharacters } from 'node:util'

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
const field = new RegExp([
  '(?:' + key + '|' + /密码|口令|密钥|令牌|[?&](?:key|sig)|\bkey(?=[ \t]*=)/.source +
    ')' + /\\?["'\x60]?[ \t]*[=:：][ \t]*/.source,
  /--(?:password|passwd|token|api-key|secret|client-secret)[ \t]+/.source,
  /\bBearer[ \t]+/.source,
].join('|'), 'gi')
const credentials = /\b([a-z][a-z0-9+.-]{0,32}:\/\/)[^\s/?#]+@/gi
const standalone = /\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{12,}|xox[baprs]-[a-z0-9-]{12,}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)/gi
const scheme = /(?:Bearer|Basic|Token)[ \t]+/iy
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
      pending = false
      const value = line.trimStart()
      if (/^["'\x60]/.test(value) && quoteEnd(value, 1, value[0]) < 0) openQuote = value[0]
      yield mask
      continue
    }

    field.lastIndex = cursor
    for (let match; (match = field.exec(line)); ) {
      let start = field.lastIndex
      scheme.lastIndex = start
      if (scheme.test(line)) start = scheme.lastIndex
      const quote = line[start]
      out += line.slice(cursor, start)
      if (start === line.length) {
        pending = true
        cursor = start
        break
      }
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
