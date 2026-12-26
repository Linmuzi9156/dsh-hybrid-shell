// Only accept complete, predictable progress messages. A retry, skipped number,
// new prefix, suffix, stack frame or any other text breaks the run.
const numbered = /^((?:INFO|\[INFO\]) (?:processing|loading|indexing|building|compiling) (?:module|item|file|record|batch|chunk|row|task)[ _-])(\d{1,12})$/i
const fraction = /^((?:INFO|\[INFO\]) (?:processing|loading|indexing|building|compiling|uploading|downloading) (?:items? |files? )?)(\d{1,12})\/([1-9]\d{0,11})( OK)?$/i
const stamp = /^(\[?)((?:\d{4}-\d\d-\d\d[T ])?)([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:([.,])(\d{1,3}))?(Z|[+-](?:(?:0\d|1[0-3]):?[0-5]\d|14:?00))?(\]?) /

// Compare local clocks only within one date, zone and format. Preserve
// the boundaries of a stall or a clock reset, even for sequential items.
function clock(text) {
  const match = stamp.exec(text)
  if (!match) return
  const [raw, open, date, h, m, s, decimal = '', part = '', zone = '', close] = match
  if (open.length !== close.length) return
  if (date) {
    const day = date.slice(0, -1)
    const time = Date.parse(day + 'T00:00:00Z')
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== day) return
  }
  return {
    format: open + date + decimal + part.length + zone,
    millis: (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000 + Number(part.padEnd(3, '0')),
    rest: text.slice(raw.length),
  }
}

function progress(line) {
  const row = /^([1-9]\d*): (.+)$/.exec(line)
  if (!row) return
  const time = clock(row[2])
  const body = time?.rest ?? row[2]
  const match = numbered.exec(body) ?? fraction.exec(body)
  if (!match) return
  const [, prefix, digits, total, status] = match
  if (total && (Number(digits) === 0 || Number(digits) > Number(total))) return
  return { number: Number(row[1]), prefix, digits, total, status, time }
}

function follows(prev, next) {
  return next && next.number === prev.number + 1 && prev.prefix === next.prefix &&
    prev.total === next.total && prev.status === next.status &&
    prev.time?.format === next.time?.format &&
    (!prev.time || (next.time.millis >= prev.time.millis && next.time.millis - prev.time.millis <= 60000)) &&
    next.digits === String(Number(prev.digits) + 1).padStart(prev.digits.length, '0')
}

// Both native read and grep use numbered lines. Gaps in either sequence
// must remain visible, including non-matching lines between grep hits.
export function progressEnd(lines, start) {
  let prev = progress(lines[start])
  let end = start + 1
  while (prev && end < lines.length) {
    const next = progress(lines[end])
    if (!follows(prev, next)) break
    prev = next
    end++
  }
  return end
}

// Recognise the three native DSH read footers, including byte-capped windows.
function validFooter(footer, count, totalLines) {
  const more = `. Use offset=${count + 1} to continue.)`
  if (footer === `(End of file - total ${count} lines)`) return totalLines === undefined || totalLines === count
  if (footer === `(Output capped. Showing lines 1-${count}${more}`) return true
  const total = footer.match(/ of ([1-9]\d*)\./)?.[1]
  return Number(total) > count && (totalLines === undefined || Number(total) === totalLines) &&
    footer === `(Showing lines 1-${count} of ${total}${more}`
}

// The caller checks the read arguments. Verify the rendered envelope too, so
// unknown formats, partial ranges and already shortened results pass through.
export function logWindow(rows, totalLines) {
  const lines = rows.slice(3, -3)
  if (!/^<path>[^<>\r]+\.[Ll][Oo][Gg](?:\.\d+)?<\/path>$/.test(rows[0]) ||
      rows[1] !== '<type>file</type>' || rows[2] !== '<content>' ||
      rows.at(-1) !== '</content>' || rows.at(-3) !== '' ||
      !validFooter(rows.at(-2), lines.length, totalLines) ||
      !lines.every((line, i) => line.startsWith(`${i + 1}: `))) return
  return { lines, end: rows.at(-2).startsWith('(End of file - total ') }
}

export function compactLogPreview(text) {
  if (typeof text !== 'string' || text.length < 4096) return text
  const rows = text.split('\n')
  const page = logWindow(rows)
  if (!page) return text
  const { lines } = page

  const preview = rows.slice(0, 3)
  for (let i = 0; i < lines.length;) {
    const end = progressEnd(lines, i)
    if (end - i >= 10) {
      preview.push(lines[i], lines[i + 1],
        `(Preview omitted progress lines ${i + 3}-${end - 2}. Use read with offset and limit for the original lines.)`,
        lines[end - 2], lines[end - 1])
    } else {
      preview.push(...lines.slice(i, end))
    }
    i = end
  }
  return preview.length === lines.length + 3 ? text : preview.concat(rows.slice(-3)).join('\n')
}
