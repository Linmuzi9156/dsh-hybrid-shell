// Only accept complete, predictable progress messages. A retry, skipped number,
// new prefix, suffix, stack frame or any other text breaks the run.
const numbered = /^\d+: ((?:INFO|\[INFO\]) (?:processing|loading|indexing|building|compiling) (?:module|item|file|record|batch|chunk|row|task)[ _-])(\d{1,12})$/i
const fraction = /^\d+: ((?:INFO|\[INFO\]) (?:processing|loading|indexing|building|compiling) )(\d{1,12})\/([1-9]\d{0,11})$/i

function progress(line) {
  const match = numbered.exec(line) ?? fraction.exec(line)
  if (!match) return
  const [, prefix, digits, total] = match
  if (total && (Number(digits) === 0 || Number(digits) > Number(total))) return
  return { prefix, digits, total }
}

function follows(prev, next) {
  return next && prev.prefix === next.prefix && prev.total === next.total &&
    next.digits === String(Number(prev.digits) + 1).padStart(prev.digits.length, '0')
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
  if (!/^<path>[^<>\r]+\.[Ll][Oo][Gg]<\/path>$/.test(rows[0]) ||
      rows[1] !== '<type>file</type>' || rows[2] !== '<content>' ||
      rows.at(-1) !== '</content>' || rows.at(-3) !== '' ||
      !validFooter(rows.at(-2), lines.length) ||
      !lines.every((line, i) => line.startsWith(`${i + 1}: `))) return text

  const preview = rows.slice(0, 3)
  for (let i = 0; i < lines.length;) {
    let prev = progress(lines[i])
    let end = i + 1
    while (prev && end < lines.length) {
      const next = progress(lines[end])
      if (!follows(prev, next)) break
      prev = next
      end++
    }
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
