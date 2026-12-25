// The PowerShell console and a native child can write different encodings to
// the very same redirected handle. Preserve UTF-8 records, decode legacy
// Chinese console text only with a code page reported by this process.
import { isAscii, isUtf8 } from 'node:buffer'

const labels = new Map([[936, 'gbk'], [950, 'big5'], [54936, 'gb18030']])
const empty = Buffer.alloc(0)
const earlyLimit = 8192
export const marker = 'DSH-CP:'
const prefix = Buffer.from(marker)

// A line normally fits in one OS read. Carry incomplete UTF-8 prefixes before
// considering GBK (the first two bytes of a UTF-8 triple can be valid GBK).
// Once a line needs the console decoder, let it keep any split lead byte.
function textStream(page, send, consoleOnly) {
  const label = labels.get(page)
  if (!label) return { write: send, end() {} }
  const legacy = new TextDecoder(label, { ignoreBOM: true })
  // GBK D2 BB ("一") is also legal UTF-8 for "һ". When the only producer
  // is a known PowerShell text cmdlet, its declared console page wins.
  if (consoleOnly) {
    const emit = text => { if (text) send(Buffer.from(text)) }
    return {
      write: data => emit(legacy.decode(data, { stream: true })),
      end: () => emit(legacy.decode()),
    }
  }
  let active = false
  let tail = empty

  function write(chunk, final = false) {
    const data = tail.length ? Buffer.concat([tail, chunk]) : chunk
    tail = empty
    if (!active && isAscii(data)) return send(data)
    const parts = []
    let offset = 0
    while (offset < data.length || (final && active)) {
      const lf = data.indexOf(10, offset)
      const partial = !final && lf === -1
      const piece = data.subarray(offset, lf < 0 ? data.length : lf + 1)
      offset += piece.length
      if (!active && isUtf8(piece)) {
        parts.push(piece)
        continue
      }
      if (!active && partial) {
        try {
          const valid = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(piece, { stream: true })
          const size = Buffer.byteLength(valid)
          if (size) parts.push(piece.subarray(0, size))
          tail = Buffer.from(piece.subarray(size))
          continue
        } catch { /* not UTF-8, even allowing a split character */ }
      }
      const text = legacy.decode(piece, { stream: partial })
      if (text) parts.push(Buffer.from(text))
      active = partial
    }
    if (parts.length) send(parts.length === 1 ? parts[0] : Buffer.concat(parts))
  }

  return { write, end() { if (active || tail.length) write(empty, true) } }
}

// The ASCII first line precedes user output. Pipes can arrive out of order.
// Never expose this line to job readers, size accounting or spill files.
// Without a valid header, retain the host's default UTF-8 interpretation.
export function routeBytes(stdout, stderr, consoleOnly = false) {
  let head = empty
  let early = empty
  let out, err

  function begin(page, rest) {
    try {
      out = textStream(page, stdout, consoleOnly)
      err = textStream(page, stderr, consoleOnly)
    } catch {
      out = textStream(0, stdout)
      err = textStream(0, stderr)
    }
    head = empty
    if (early.length) err.write(early)
    early = empty
    if (rest.length) out.write(rest)
  }

  return {
    stdout(chunk) {
      if (out) return out.write(chunk)
      const buf = head.length ? Buffer.concat([head, chunk]) : chunk
      if (!buf.subarray(0, prefix.length).equals(prefix.subarray(0, buf.length))) return begin(0, buf)
      const lf = buf.indexOf(10)
      if (lf < 0 && buf.length <= prefix.length + 6) {
        head = Buffer.from(buf)
        return
      }
      if (lf < 0 || lf > prefix.length + 6) return begin(0, buf)
      const code = buf.toString('latin1', prefix.length, lf)
      if (!/^\d{1,5}\r?$/.test(code)) return begin(0, buf)
      begin(Number(code), buf.subarray(lf + 1))
    },
    stderr(chunk) {
      if (err) return err.write(chunk)
      if (early.length + chunk.length <= earlyLimit) {
        early = Buffer.concat([early, chunk])
      } else {
        if (early.length) stderr(early)
        early = empty
        stderr(chunk)
      }
    },
    end() {
      if (!out) begin(0, head)
      out.end()
      err.end()
    },
  }
}

// A byte-exact tail may start inside a UTF-8 character. Discard only orphan
// continuation bytes, never a literal replacement character or the spill.
export function alignedReader(reader) {
  if (typeof reader.snapshot !== 'function') return reader
  return {
    readFrom(offset) {
      const result = reader.readFrom(offset)
      if (!result.lossy || !result.text.startsWith('\uFFFD')) return result
      const bytes = reader.snapshot().bytes
      let skip = 0
      while (skip < 3 && (bytes[skip] & 0xc0) === 0x80) skip++
      return skip ? { ...result, text: bytes.toString('utf8', skip) } : result
    },
  }
}

// Ask the DSH subprocess service for its managed raw pipes. Feed the converted
// bytes to DSH's own bounded collectors, retaining its cursor and spill model.
export function collectPwsh(subprocess, spec, api, consoleOnly) {
  const binding = api.prepareManagedProcessBinding()
  const collected = {}
  const channels = ['stdout', 'stderr']
  for (const name of channels) {
    const mode = spec.stdio[name]
    if (!Number.isSafeInteger(mode?.maxBytes) || mode.maxBytes < 1) throw new Error('DSH PowerShell 输出接口已变化')
    collected[name] = new api.OutputCollector(mode.maxBytes, name, mode.spill && {
      maxBytes: mode.spill.maxBytes, dir: binding.spillDir, onFailure: binding.onSpillFailure,
    })
  }
  const bytes = routeBytes(data => collected.stdout.push(data), data => collected.stderr.push(data), consoleOnly)
  const proc = subprocess.spawn({ ...spec, stdio: { ...spec.stdio, stdout: 'pipe', stderr: 'pipe' } })
  for (const name of channels) proc[name]?.on('data', bytes[name])
  const done = proc.done.finally(() => {
    // DSH settles after drain or its own grace timeout. Close our pipe ends
    // at the same boundary as its native collect mode.
    for (const name of channels) proc[name]?.destroy()
    bytes.end()
    for (const name of channels) collected[name].seal()
  })
  return { ...proc, stdout: undefined, stderr: undefined, done,
    collected: { stdout: alignedReader(collected.stdout), stderr: alignedReader(collected.stderr) } }
}
