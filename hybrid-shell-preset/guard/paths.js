// Only the Windows Hybrid adapter calls these helpers. The native executor
// still resolves the path, checks permissions and records the file version.
const fields = new Map([
  ['read', 'file_path'], ['read_image', 'file_path'], ['edit', 'file_path'], ['write', 'file_path'],
  ['glob', 'path'], ['grep', 'path'], ['bash', 'workdir'], ['pwsh', 'workdir'],
])
const device = /^(?:con(?:in\$|out\$)?|prn|aux|nul|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

// Only unambiguous Git for Windows drive roots. No dot traversal, network
// paths, device names, alternate streams or lossy Windows normalization.
function drivePath(path) {
  if (typeof path !== 'string' || !/^\/[A-Za-z](?:\/|$)/.test(path) ||
      /[\x00-\x1f\x7f-\x9f\\:*?"<>|]/.test(path) || path.includes('//')) return
  const rest = path.slice(3)
  if (rest && rest.replace(/\/$/, '').split('/').some(part => /[. ]$/.test(part) || device.test(part))) return
  return path[1].toUpperCase() + ':/' + rest
}

function mapping(name, args, exec) {
  const key = fields.get(name)
  if (!key || !exec || !args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args, key)) return
  // DSH 0.3 names remote targets host, earlier builds use environment.
  for (const item of [exec, exec.parent, args]) {
    if (item?.host !== undefined || item?.environment !== undefined) return
  }
  const original = args[key]
  const native = drivePath(original)
  if (native) return { key, original, native }
}

export function translateArguments(name, args, exec) {
  const mapped = mapping(name, args, exec)
  return mapped ? { ...args, [mapped.key]: mapped.native } : args
}

// Only compare path separators and the drive letter. A symlink's resolved
// target or another path must never be presented as the requested file.
function comparable(path) {
  if (typeof path !== 'string' || !/^[A-Za-z]:[\\/]/.test(path)) return
  return path[0].toUpperCase() + path.slice(1).replaceAll('\\', '/').replace(/\/$/, '')
}

function searchText(name, text, value, { native, original }) {
  const grep = name === 'grep'
  const rows = grep ? value?.matches : value?.paths
  if (!Array.isArray(rows) || !rows.length) return text
  const root = comparable(native)
  const lines = text.split('\n')
  // Index only the short visible page. The full result can include many
  // thousands of entries, and most searches return relative paths only.
  const pending = new Map()
  for (let i = 0; i < lines.length; i++) {
    // A grep heading sits between a blank line and its first numbered hit.
    // A glob page ends at the blank line before the native spill notice.
    if (grep && (lines[i - 1] !== '' || !/^Line \d+: /.test(lines[i + 1]))) continue
    if (!grep && lines[i] === '') break
    const path = comparable(lines[i])
    if (path === root) pending.set(lines[i], [i, original])
    else if (path?.startsWith(root + '/')) {
      const result = original.replace(/\/$/, '') + path.slice(root.length)
      if (drivePath(result)) pending.set(lines[i], [i, result])
    }
  }
  if (!pending.size) return text
  for (const row of rows) {
    const key = grep ? row?.path : row
    const entry = pending.get(key)
    if (!entry) continue
    lines[entry[0]] = entry[1]
    pending.delete(key)
    if (!pending.size) break
  }
  return lines.join('\n')
}

function errorText(name, text, { native, original }) {
  const same = path => comparable(path) === comparable(native)
  // Never scan stderr, regex diagnostics or source snippets for path-like
  // text. Only known native file and ripgrep error slots are eligible.
  if (name === 'glob' || name === 'grep') {
    return text.replace(/^(Error: (?:glob|grep) search failed \(exit \d+\): rg: )([A-Za-z]:[\\/][^:\r\n]+)(: IO error for operation on ([A-Za-z]:[\\/][^:\r\n]+))?(?=: )/,
      (all, prefix, path, suffix = '', repeated) => {
        if (!same(path)) return all
        return prefix + original + (same(repeated) ? ': IO error for operation on ' + original : suffix)
      })
  }
  if (name === 'bash' || name === 'pwsh') return text
  return text.replace(/^(Error: (?:cannot (?:read|write|edit|modify|resolve|stat|list)|offset \d+ is out of range for) ")([^"\r\n]+)(?=")/,
    (all, prefix, path) => same(path) ? prefix + original : all)
}

// Isolated copies of a project often have different absolute roots. Echo
// the requested relative path only if the native result names that exact
// file under the session root. Never use this mapping for execution.
function localEcho(name, exec, result) {
  if ((name !== 'read' && name !== 'edit') || result.isError || exec?.parent !== undefined) return
  const args = exec?.arguments
  if (!args || !Object.hasOwn(args, 'file_path') || exec.host !== undefined ||
      exec.environment !== undefined || args.host !== undefined || args.environment !== undefined) return
  const original = args.file_path
  const cwd = comparable(exec.agent?.session?.header?.cwd)
  if (!cwd || typeof original !== 'string' || /[\r\n\u2028\u2029]/.test(cwd + original)) return
  const relative = original.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!relative || relative.endsWith('/') || !drivePath('/c/' + relative)) return
  const native = cwd + '/' + relative
  if (comparable(result.value?.path) !== native) return
  return { key: 'file_path', native, original }
}

// Restore only the first model-facing text block after log masking and
// compaction. The structured value, UI metadata and error identity stay native.
export function displayPaths(name, exec, result) {
  const content = result?.content
  const block = content?.[0]
  if (!Array.isArray(content) || block?.type !== 'text' || typeof block.text !== 'string') return content
  const mapped = mapping(name, exec?.arguments, exec) ?? localEcho(name, exec, result)
  if (!mapped) return content
  const { value } = result
  const { original, native } = mapped
  let text = block.text
  if (result.isError) text = errorText(name, text, mapped)
  else if (mapped.key === 'path') text = searchText(name, text, value, mapped)
  else if (mapped.key === 'file_path' && comparable(value?.path) === comparable(native)) {
    if (name === 'edit') {
      const start = 'The file ' + value.path
      if (text.startsWith(start + ' has been updated')) text = 'The file ' + original + text.slice(start.length)
    } else {
      const header = '<path>' + value.path + '</path>\n'
      if (text.startsWith(header)) text = '<path>' + original + '</path>\n' + text.slice(header.length)
    }
  }
  return text === block.text ? content : [{ ...block, text }, ...content.slice(1)]
}
