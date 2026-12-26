// Only accept complete, predictable progress messages. A retry, skipped number,
// new prefix, suffix, stack frame or any other text breaks the run.
const numbered = /^\d+: ((?:INFO|\[INFO\]) (?:processing|loading|indexing|building|compiling) (?:module|item|file|record|batch|chunk|row|task)[ _-])(\d{1,12})$/i
const fraction = /^\d+: ((?:INFO|\[INFO\]) (?:processing|loading|indexing|building|compiling|uploading|downloading) (?:items? |files? )?)(\d{1,12})\/([1-9]\d{0,11})( OK)?$/i

function progress(line) {
  const match = numbered.exec(line) ?? fraction.exec(line)
  if (!match) return
  const [, prefix, digits, total, status] = match
  if (total && (Number(digits) === 0 || Number(digits) > Number(total))) return
  return { number: Number(line.slice(0, line.indexOf(':'))), prefix, digits, total, status }
}

function follows(prev, next) {
  return next && next.number === prev.number + 1 && prev.prefix === next.prefix &&
    prev.total === next.total && prev.status === next.status &&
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
function validFooter(footer, count) {
  const more = `. Use offset=${count + 1} to continue.)`
  if (footer === `(End of file - total ${count} lines)` ||
      footer === `(Output capped. Showing lines 1-${count}${more}`) return true
  const total = footer.match(/ of ([1-9]\d*)\./)?.[1]
  return Number(total) > count && footer === `(Showing lines 1-${count} of ${total}${more}`
}

// The caller checks the read arguments. Verify the rendered envelope too, so
// unknown formats, partial ranges and already shortened results pass through.
export function compactLogPreview(text) {
  if (typeof text !== 'string' || text.length < 4096) return text
  const rows = text.split('\n')
  const lines = rows.slice(3, -3)
  if (!/^<path>[^<>\r]+\.[Ll][Oo][Gg](?:\.\d+)?<\/path>$/.test(rows[0]) ||
      rows[1] !== '<type>file</type>' || rows[2] !== '<content>' ||
      rows.at(-1) !== '</content>' || rows.at(-3) !== '' ||
      !validFooter(rows.at(-2), lines.length) ||
      !lines.every((line, i) => line.startsWith(`${i + 1}: `))) return text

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
