import { createHash } from 'node:crypto'
import { bashCaller } from './bash-executor.js'
import { withPwshCaller } from './pwsh-executor.js'
import { hostCapabilities, toolPlugin } from './host-compat.js'
import { displayPaths, translateArguments } from './paths.js'
import { logSearchContent } from './log-read.js'
import { rgPathHint } from './dialect.js'

const components = new Set(['tool-fs', 'tool-fs-search', 'tool-bash', 'tool-pwsh'])

// Only shorten known, reviewed DSH descriptions on this preset's copy.
// A changed warning, translation or dynamic description must pass through.
const toolHelp = new Map([
  ['bash', {
    digest: '84bd1b0a8a6ef4f6ab9528d551550b679c313078ae2766d0e216ba4302666e8b',
    text: 'Fresh bash -c. Full access only. Pass description before command, use workdir. ' +
      'Check resolved absolute targets before move/delete. Guard paths with ${VAR:?}. ' +
      'Never bypass denials. Long output shows tail and saved path if available.',
  }],
  ['pwsh', {
    digest: '4969453347975a7c1672b9c1367e2c8af5a4513c551279fd402a795ab9a96bda',
    text: 'Fresh pwsh -Command. Pass description before command, use workdir, Windows paths and $env:NAME. ' +
      'Never assign automatic variables ($HOME ignores case). Check resolved absolute targets before move/delete. ' +
      'In read-only ConstrainedLanguage use cmdlets and core types. Restricted modes block named pipes ' +
      '(child capture may hit EPERM). Pipelines work. Never bypass denials. Request approval for the exact operation only. ' +
      'Long output shows tail and saved path if available.',
  }],
  ['glob', {
    digest: '875a9fffd27d99ec00e207912a876b79f4876516a48f2fc55ff99c5d014a6777',
    text: 'Match files only by glob, including hidden and ignored files. First 100 paths by modification time. ' +
      'Larger results show the saved list path.',
  }],
  ['grep', {
    digest: '9dcc3d278e344c768a0ce9a85a8a2b46c97a35316e11d36570a333e139eb4c18',
    text: 'Search by ripgrep regex. Up to 250 matching lines with line numbers by file. ' +
      'Larger results show the saved list path.',
  }],
])

function reviewedHelp({ name, description }) {
  const help = toolHelp.get(name)
  if (help && typeof description === 'string' &&
      createHash('sha256').update(description).digest('hex') === help.digest) return help.text
}

// Give a way to reach a clipped source line without reading again here
// or restoring any bytes that the native renderer chose to omit.
function clippedSource(name, value, text) {
  if (typeof text !== 'string' || !text.includes('(line truncated') || text.includes('【已隐藏】')) return false
  const eligible = path => typeof path === 'string' &&
    /\.(?:[cm]?[jt]sx?|vue|py|go|rs|java|cpp|cs|css|html|csv|tsv)$/i.test(path) &&
    !/(?:^|[\\/])(?:\.|credentials[.]|secrets[.]|node_modules[\\/])|\.(?:log|min|bundle)\./i.test(path)
  if (name === 'read' && eligible(value?.path) && Array.isArray(value.lines) && text.includes('\n<content>\n')) {
    return value.lines.some(row => {
      const cut = typeof row?.text === 'string' && /\.\.\. \(line truncated to (\d+) chars\)$/.exec(row.text)
      return cut && cut.index === Number(cut[1]) && Number.isSafeInteger(row.number) &&
        text.includes('\n' + row.number + ': ' + row.text + '\n')
    })
  }
  if (name !== 'grep' || !Array.isArray(value?.matches) || value.matches.length !== 1 ||
      value.incomplete !== undefined || !text.endsWith(' (line truncated)')) return false
  const row = value.matches[0]
  if (!eligible(row?.path) || !Number.isSafeInteger(row.lineNumber) || typeof row.line !== 'string') return false
  const header = 'Found 1 match\n\n' + row.path + '\nLine ' + row.lineNumber + ': '
  return text.startsWith(header) && row.line.length > text.length - header.length - ' (line truncated)'.length
}

// Retain the single-hit cue for ordinary lookups.
function guideLookup(name, exec, result, content) {
  if (!['grep', 'glob', 'read'].includes(name) || result.isError || exec?.parent !== undefined ||
      exec?.host !== undefined || exec?.environment !== undefined || exec?.arguments?.host !== undefined ||
      exec?.arguments?.environment !== undefined ||
      !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') return content
  const { value } = result
  const text = content[0].text
  let hint
  if (clippedSource(name, value, text)) {
    hint = '长行被截短。若仍缺线索，可在允许的项目文件内用 project-navigator 的 find 关键词 --in 文件 或 read 文件:行:列。编辑仍需内置 read。'
  } else if (name === 'read') return content
  else if (name === 'glob') {
    if (!Array.isArray(value?.paths) || value.paths.length !== 1 ||
        !text || text !== value.paths[0] || /[\r\n]/.test(text)) return content
    hint = 'Use the path directly if it matches.'
  } else {
    if (!Array.isArray(value?.matches) || value.matches.length !== 1 || value.incomplete !== undefined) return content
    const row = value.matches[0]
    if (!row || !Number.isSafeInteger(row.lineNumber) || typeof row.path !== 'string' ||
        typeof row.line !== 'string' || /[\r\n]/.test(row.path + row.line) ||
        /【已隐藏】|\.\.\. \(line truncated to \d+ chars\)$/.test(row.line) ||
        text !== `Found 1 match\n\n${row.path}\nLine ${row.lineNumber}: ${row.line}`) return content
    hint = 'Cite if sufficient. Read before editing.'
  }
  return [...content, { type: 'text', text: hint }]
}

// Navigation checks and native edit authorization use separate observations.
// Provide a next step without retrying a mutation or touching error metadata.
function guideEdit(exec, result, content) {
  if (!result.isError || exec?.host !== undefined ||
      exec?.environment !== undefined || exec?.parent || !Array.isArray(content)) return content
  const code = result.error?.info?.code
  if (!['FS_NOT_OBSERVED', 'FS_STALE_VERSION'].includes(code)) return content
  const action = code === 'FS_STALE_VERSION' ? '文件内容或状态已变化，请保留对方的修改。' : '导航或搜索结果不能代替编辑前读取。'
  return [...content, { type: 'text', text: action + '先用 DSH 内置 read 重读目标行，核对后再编辑，不要原样重试。' }]
}

// A sandbox failure happens before PowerShell starts. An rg argument error
// instead arrives as a completed local process with a nonzero exit code.
function guideShell(exec, result, content) {
  if (exec?.host !== undefined || exec?.environment !== undefined || exec?.parent !== undefined ||
      exec?.arguments?.host !== undefined || exec?.arguments?.environment !== undefined ||
      !Array.isArray(content) || content[0]?.type !== 'text') return content
  if (result.isError) {
    if (!/^(?:Error: )?sandbox-local: windows-acl workspace grant failed:/.test(content[0].text)) return content
    return [...content, { type: 'text',
      text: 'Windows 未能为当前工作区初始化受限终端，命令未执行。请保留权限，不要换终端重试。可继续使用已获准的内置文件工具。' }]
  }
  const value = result.value
  const stderr = value?.stderr?.text
  if (![1, 2].includes(value?.exitCode) || value.sandbox?.denied !== false || value.aborted || value.timedOut ||
      typeof stderr !== 'string' || !stderr || stderr.length > 65536) return content
  const hint = rgPathHint(exec?.arguments?.command, stderr)
  return hint ? [...content, { type: 'text', text: hint }] : content
}

// DSH freezes the dispatch and uses its object identity for observations.
// Only the native tool implementation receives translated arguments.
export function adaptTool(tool, finalize) {
  const description = reviewedHelp(tool)
  return {
    ...tool,
    ...(description && { description }),
    origin: tool,
    execute(args, exec) {
      const input = translateArguments(tool.name, args, exec)
      const run = () => tool.execute(input, exec)
      if (tool.name === 'pwsh') return withPwshCaller(exec, run)
      return tool.name === 'bash' ? bashCaller.run(exec.agent?.session, run) : run()
    },
    ...(finalize && {
      finalizeContent(exec, result) {
        const native = tool.finalizeContent?.(exec, result) ?? result.content
        const content = tool.name === 'grep' ? logSearchContent(exec, result, native) : native
        const visible = displayPaths(tool.name, exec, { ...result, content })
        if (tool.name === 'pwsh') return guideShell(exec, result, visible)
        if (tool.name === 'edit' || tool.name === 'write') return guideEdit(exec, result, visible)
        return guideLookup(tool.name, exec, result, visible)
      },
    }),
  }
}

// Narrow facade for one Hybrid registration scope. Never patch the host's
// shared tools service. Include late registrations (attachments and jobs).
function adapterContext(ctx, finalize) {
  const tools = ctx.tools
  const registry = new Proxy(tools, {
    get(target, key) {
      if (key === 'register') return tool => tools.register(adaptTool(tool, finalize))
      return Reflect.get(target, key, target)
    },
  })
  return new Proxy(ctx, {
    get(target, key) {
      if (key === 'tools') return registry
      if (key === 'inject') return (services, fn, ...rest) => {
        // The optional image reader registers on the attachment scope.
        // Jobs re-register via the parent. Remote hosts never need a proxy.
        if (Array.isArray(services) && services.includes('attachments')) {
          return ctx.inject(services, scope => fn(adapterContext(scope, finalize)), ...rest)
        }
        return ctx.inject(services, fn, ...rest)
      }
      return Reflect.get(target, key, target)
    },
  })
}

export async function apply(ctx, { component, ...config }) {
  if (!components.has(component)) throw new Error('未知的混合模式工具组件')
  const tree = ctx.fiber.entry.parent.tree
  const native = await tree.import('@deepseek-ai/dsh-' + component)
  const plugin = toolPlugin(native)
  if (process.platform !== 'win32' || !plugin) {
    // A newer native plugin can still supply Windows-path tools. A Bash
    // call without a captured session is refused by the verified executor.
    await ctx.plugin(native.default ?? native, config).await()
    return
  }
  const { finalize } = hostCapabilities(undefined, await tree.import('@deepseek-ai/dsh-tools'))
  await ctx.plugin({
    name: 'hybrid-' + component, inject: plugin.inject, Config: plugin.Config,
    apply: (scope, resolved) => plugin.apply(adapterContext(scope, finalize), resolved),
  }, config).await()
}
